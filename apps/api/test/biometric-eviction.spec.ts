import { Test } from '@nestjs/testing';
import { BiometricsService } from '../src/devices/biometrics.service';
import { MaintenanceService } from '../src/common/maintenance.service';
import { PrismaModule } from '../src/common/prisma.module';
import { PrismaService } from '../src/common/prisma.service';
import { SocietiesModule } from '../src/societies/societies.module';
import { SocietiesService } from '../src/societies/societies.service';

const SOCIETY = '11111111-1111-4111-8111-111111111111';
const FLAT = '22222222-2222-4222-8222-222222222222';
const MEMBER = '33333333-3333-4333-8333-333333333333';
const admin: any = { sub: '44444444-4444-4444-8444-444444444444', isPlatformAdmin: false };

function setup(remainingFlats: number) {
  const events: string[] = [];
  const prisma: any = {
    residentFlatMembership: {
      findUnique: jest.fn().mockResolvedValue({ id: 'link-1', endedAt: null }),
      update: jest.fn().mockResolvedValue({}),
      count: jest.fn().mockResolvedValue(remainingFlats),
    },
    societyMembership: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    visitorPass: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    biometricIdentity: { findUnique: jest.fn().mockResolvedValue(null) },
    biometricTemplate: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
    biometricConsent: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    $executeRaw: jest.fn().mockResolvedValue(0),
    $transaction: jest.fn(async (callback: (tx: any) => Promise<unknown>) => {
      const result = await callback(prisma);
      events.push('committed');
      return result;
    }),
  };
  const authz: any = { flat: jest.fn().mockResolvedValue({ societyId: SOCIETY, role: 'SOCIETY_ADMIN' }) };
  const biometrics = { evictUser: jest.fn(() => events.push('evicted')) };
  const service = new SocietiesService(prisma, authz, {} as any, {} as any, biometrics as any);
  return { prisma, service, biometrics, events };
}

describe('removing a resident from their last flat', () => {
  it('evicts the cached biometric templates once the removal has committed', async () => {
    const { service, biometrics, events, prisma } = setup(0);

    await service.removeFlatMember(admin, FLAT, MEMBER);

    expect(prisma.biometricTemplate.deleteMany).toHaveBeenCalledWith({ where: { societyId: SOCIETY, userId: MEMBER } });
    expect(biometrics.evictUser).toHaveBeenCalledWith(SOCIETY, MEMBER);
    expect(events).toEqual(['committed', 'evicted']);
  });

  it('keeps the templates of a resident who still has another flat', async () => {
    const { service, biometrics, prisma } = setup(1);

    await service.removeFlatMember(admin, FLAT, MEMBER);

    expect(prisma.biometricTemplate.deleteMany).not.toHaveBeenCalled();
    expect(biometrics.evictUser).not.toHaveBeenCalled();
  });
});

describe('biometric eviction wiring', () => {
  it('gives the maintenance sweep and the society service the gate\'s BiometricsService', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [PrismaModule, SocietiesModule] })
      .overrideProvider(PrismaService)
      .useValue({})
      .compile();
    const biometrics = moduleRef.get(BiometricsService, { strict: false });

    expect(moduleRef.get(MaintenanceService, { strict: false })['biometrics']).toBe(biometrics);
    expect(moduleRef.get(SocietiesService, { strict: false })['biometrics']).toBe(biometrics);
  });
});
