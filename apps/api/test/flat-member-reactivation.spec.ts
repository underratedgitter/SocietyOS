import { AuthzService } from '../src/common/authz.service';
import { SocietiesService } from '../src/societies/societies.service';
import type { JwtUser } from '../src/auth/jwt-auth.guard';

const SOCIETY = '11111111-1111-4111-8111-111111111111';
const FLAT = '44444444-4444-4444-8444-444444444444';
const MEMBER = '66666666-6666-4666-8666-666666666666';

function caller(sub: string): JwtUser {
  return { sub, email: `${sub}@societyos.dev`, name: 'Caller', isPlatformAdmin: false, mustChangePassword: false };
}
const resident = caller('77777777-7777-4777-8777-777777777777');
const admin = caller('55555555-5555-4555-8555-555555555555');

const dto = { name: 'Ravi Rao', email: 'ravi@example.com', relationship: 'FAMILY' as const };

function setup(callerRole: 'RESIDENT' | 'SOCIETY_ADMIN', memberStatus: string, temporaryPassword: string | null = null) {
  const prisma: any = {
    flat: {
      findUnique: jest.fn().mockResolvedValue({
        id: FLAT,
        flatNumber: 'A-101',
        building: { id: 'building-1', name: 'Tower A', societyId: SOCIETY },
      }),
    },
    societyMembership: {
      findUnique: jest.fn(async ({ where }: any) => {
        const userId = where.societyId_userId.userId;
        if (userId === MEMBER) {
          if (memberStatus === 'NONE') return null;
          return { id: 'member-membership', societyId: SOCIETY, userId: MEMBER, role: 'RESIDENT', status: memberStatus };
        }
        return { id: 'caller-membership', societyId: SOCIETY, userId, role: callerRole, status: 'ACTIVE' };
      }),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
    residentFlatMembership: {
      findFirst: jest.fn().mockResolvedValue({ id: 'caller-link', flatId: FLAT, endedAt: null }),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    $transaction: jest.fn(async (callback: (tx: any) => unknown) => callback(prisma)),
  };
  const auth: any = {
    findOrCreateUserWithTemporaryPassword: jest.fn().mockResolvedValue({
      user: { id: MEMBER, name: 'Ravi Rao', email: 'ravi@example.com', isPlatformAdmin: false },
      temporaryPassword,
    }),
  };
  const service = new SocietiesService(prisma as any, new AuthzService(prisma as any), auth, {} as any);
  return { prisma, service };
}

describe('addFlatMember on an inactive society membership', () => {
  it.each(['DISABLED', 'PENDING_APPROVAL', 'INVITED'])(
    'refuses a resident reactivating a %s membership',
    async (status) => {
      const { prisma, service } = setup('RESIDENT', status);

      await expect(service.addFlatMember(resident, FLAT, dto)).rejects.toMatchObject({
        code: 'MEMBERSHIP_NOT_ACTIVE',
        status: 409,
      });
      expect(prisma.societyMembership.update).not.toHaveBeenCalled();
      expect(prisma.residentFlatMembership.create).not.toHaveBeenCalled();
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    },
  );

  it('lets an administrator reactivate a disabled membership', async () => {
    const { prisma, service } = setup('SOCIETY_ADMIN', 'DISABLED');

    await service.addFlatMember(admin, FLAT, dto);

    expect(prisma.societyMembership.update).toHaveBeenCalledWith({
      where: { id: 'member-membership' },
      data: { status: 'ACTIVE' },
    });
    expect(prisma.residentFlatMembership.create).toHaveBeenCalled();
  });

  it('still lets a resident add a family member who is already active', async () => {
    const { prisma, service } = setup('RESIDENT', 'ACTIVE');

    await service.addFlatMember(resident, FLAT, dto);

    expect(prisma.societyMembership.update).not.toHaveBeenCalled();
    expect(prisma.residentFlatMembership.create).toHaveBeenCalledWith({
      data: { flatId: FLAT, userId: MEMBER, relationship: 'FAMILY' },
    });
  });

  it('refuses a resident attaching an existing account that is not a member of the society', async () => {
    const { prisma, service } = setup('RESIDENT', 'NONE');

    await expect(service.addFlatMember(resident, FLAT, dto)).rejects.toMatchObject({
      code: 'ACCOUNT_NOT_IN_SOCIETY',
      status: 409,
    });
    expect(prisma.societyMembership.create).not.toHaveBeenCalled();
    expect(prisma.residentFlatMembership.create).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('lets a resident invite a family member whose account is created by the invitation', async () => {
    const { prisma, service } = setup('RESIDENT', 'NONE', 'temp-pass-123');

    await service.addFlatMember(resident, FLAT, dto);

    expect(prisma.societyMembership.create).toHaveBeenCalledWith({
      data: { societyId: SOCIETY, userId: MEMBER, role: 'RESIDENT', status: 'ACTIVE' },
    });
    expect(prisma.residentFlatMembership.create).toHaveBeenCalled();
  });

  it('lets an administrator attach an existing account from another society', async () => {
    const { prisma, service } = setup('SOCIETY_ADMIN', 'NONE');

    await service.addFlatMember(admin, FLAT, dto);

    expect(prisma.societyMembership.create).toHaveBeenCalled();
    expect(prisma.residentFlatMembership.create).toHaveBeenCalled();
  });
});
