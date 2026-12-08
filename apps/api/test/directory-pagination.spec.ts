import { SocietiesService } from '../src/societies/societies.service';

const SOCIETY = '11111111-1111-4111-8111-111111111111';

const membershipRow = (n: number) => ({
  id: `membership-${n}`,
  status: 'ACTIVE',
  requestedRelationship: null,
  requestedFlat: null,
  user: { id: `user-${n}`, name: `Resident ${n}`, email: `r${n}@example.com`, phone: null, flatMemberships: [] },
});

const flatRow = (n: number) => ({
  id: `flat-${n}`,
  flatNumber: String(100 + n),
  building: { id: 'building-1', name: 'Tower A' },
  residents: [],
});

const asPage = (result: unknown) => result as { items: { email?: string }[]; nextCursor: string | null };

function setup(role = 'SOCIETY_ADMIN') {
  const prisma: any = {
    societyMembership: { findMany: jest.fn() },
    flat: { findMany: jest.fn() },
  };
  const authz: any = { society: jest.fn().mockResolvedValue({ role }) };
  return { prisma, service: new SocietiesService(prisma, authz, {} as any, {} as any) };
}

describe('listResidents pagination', () => {
  it('returns every resident as a plain array when no page parameters are given', async () => {
    const { prisma, service } = setup();
    prisma.societyMembership.findMany.mockResolvedValue([membershipRow(1), membershipRow(2)]);

    const result = await service.listResidents('admin', SOCIETY);

    expect(Array.isArray(result)).toBe(true);
    expect(result).toHaveLength(2);
    expect(prisma.societyMembership.findMany.mock.calls[0][0]).not.toHaveProperty('take');
  });

  it('returns one page and a cursor when a limit is given', async () => {
    const { prisma, service } = setup();
    prisma.societyMembership.findMany.mockResolvedValue([1, 2, 3].map(membershipRow));

    const result = await service.listResidents('admin', SOCIETY, { limit: 2 });

    expect(prisma.societyMembership.findMany.mock.calls[0][0]).toMatchObject({
      take: 3,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    expect(result).toMatchObject({ nextCursor: 'membership-2', items: [{ userId: 'user-1' }, { userId: 'user-2' }] });
    expect(asPage(result).items).toHaveLength(2);
  });

  it('resumes after the cursor and ends with a null cursor on the last page', async () => {
    const { prisma, service } = setup();
    prisma.societyMembership.findMany.mockResolvedValue([membershipRow(3)]);

    const result = await service.listResidents('admin', SOCIETY, { cursor: 'membership-2', limit: 2 });

    expect(prisma.societyMembership.findMany.mock.calls[0][0]).toMatchObject({
      cursor: { id: 'membership-2' },
      skip: 1,
    });
    expect(result).toMatchObject({ nextCursor: null, items: [{ userId: 'user-3' }] });
  });

  it('keeps guards to active residents without emails when paged', async () => {
    const { prisma, service } = setup('GUARD');
    prisma.societyMembership.findMany.mockResolvedValue([membershipRow(1)]);

    const result = asPage(await service.listResidents('guard', SOCIETY, { limit: 10 }));

    expect(prisma.societyMembership.findMany.mock.calls[0][0].where).toMatchObject({ status: 'ACTIVE' });
    expect(result.items[0].email).toBeUndefined();
  });
});

describe('listFlats pagination', () => {
  it('returns every flat as a plain array when no page parameters are given', async () => {
    const { prisma, service } = setup();
    prisma.flat.findMany.mockResolvedValue([flatRow(1), flatRow(2)]);

    const result = await service.listFlats('admin', SOCIETY);

    expect(Array.isArray(result)).toBe(true);
    expect(prisma.flat.findMany.mock.calls[0][0]).not.toHaveProperty('take');
  });

  it('returns one page and a cursor when a limit is given', async () => {
    const { prisma, service } = setup();
    prisma.flat.findMany.mockResolvedValue([1, 2, 3].map(flatRow));

    const result = await service.listFlats('admin', SOCIETY, { limit: 2 });

    expect(prisma.flat.findMany.mock.calls[0][0]).toMatchObject({
      take: 3,
      orderBy: [{ building: { name: 'asc' } }, { flatNumber: 'asc' }, { id: 'asc' }],
    });
    expect(result).toMatchObject({ nextCursor: 'flat-2' });
    expect(asPage(result).items).toHaveLength(2);
  });

  it('resumes after the cursor', async () => {
    const { prisma, service } = setup();
    prisma.flat.findMany.mockResolvedValue([flatRow(3)]);

    const result = await service.listFlats('admin', SOCIETY, { cursor: 'flat-2', limit: 2 });

    expect(prisma.flat.findMany.mock.calls[0][0]).toMatchObject({ cursor: { id: 'flat-2' }, skip: 1 });
    expect(result).toMatchObject({ nextCursor: null });
  });
});
