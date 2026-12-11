import { SocietiesService } from '../src/societies/societies.service';

const SOCIETY = '11111111-1111-4111-8111-111111111111';

function setup() {
  const counts = {
    buildings: 3n, flats: 40n, residents: 31n, pendingResidents: 2n, activePasses: 5n, pendingPasses: 1n,
    devices: 6n, onlineDevices: 4n, openAlerts: 2n, allowedToday: 17n, deniedToday: 3n,
  };
  const recentEvents = [{ id: 'event-1' }];
  const prisma: any = {
    $queryRaw: jest.fn().mockResolvedValue([counts]),
    accessEvent: { findMany: jest.fn().mockResolvedValue(recentEvents) },
    society: { findUnique: jest.fn().mockResolvedValue({ settings: null, timezone: 'Asia/Kolkata' }) },
    building: { count: jest.fn() },
    flat: { count: jest.fn() },
    societyMembership: { count: jest.fn() },
    visitorPass: { count: jest.fn() },
    device: { count: jest.fn() },
    securityAlert: { count: jest.fn() },
  };
  const authz: any = { society: jest.fn().mockResolvedValue({ role: 'SOCIETY_ADMIN' }) };
  return { prisma, recentEvents, service: new SocietiesService(prisma, authz, {} as any, {} as any) };
}

describe('SocietiesService.overview', () => {
  it('reads all counters in one query instead of one transaction per counter', async () => {
    const { prisma, service } = setup();

    await service.overview('user-1', SOCIETY);

    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    for (const model of ['building', 'flat', 'societyMembership', 'visitorPass', 'device', 'securityAlert']) {
      expect(prisma[model].count).not.toHaveBeenCalled();
    }
    expect(prisma.accessEvent.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.society.findUnique).toHaveBeenCalledTimes(1);
  });

  it('keeps the response shape, with numeric counts', async () => {
    const { recentEvents, service } = setup();

    const result = await service.overview('user-1', SOCIETY);

    expect(result).toEqual({
      counts: {
        buildings: 3, flats: 40, residents: 31, pendingResidents: 2, activePasses: 5, pendingPasses: 1,
        devices: 6, onlineDevices: 4, openAlerts: 2, allowedToday: 17, deniedToday: 3,
      },
      recentEvents,
      policy: expect.any(Object),
      timezone: 'Asia/Kolkata',
      role: 'SOCIETY_ADMIN',
    });
  });
});
