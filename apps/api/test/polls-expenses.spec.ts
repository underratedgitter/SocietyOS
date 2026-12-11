import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AuthzService } from '../src/common/authz.service';
import { PrismaService } from '../src/common/prisma.service';
import { CreateExpenseDto, CreatePollDto } from '../src/societies/polls-expenses.dto';
import { PollsService } from '../src/societies/polls.service';

describe('Poll voting', () => {
  const poll = {
    id: 'poll', societyId: 'society', audience: 'SOCIETY', buildingId: null, mode: 'SINGLE',
    options: ['Yes', 'No'], opensAt: new Date(0), closesAt: new Date('2099-01-01'), closedAt: null,
  };
  const db = {
    flat: { findUnique: jest.fn() },
    societyMembership: { findUnique: jest.fn() },
    residentFlatMembership: { findFirst: jest.fn() },
    poll: { findFirst: jest.fn(), findMany: jest.fn() },
    pollVote: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn() },
    $queryRaw: jest.fn(),
    auditLog: { create: jest.fn() },
    $executeRaw: jest.fn(),
    $transaction: jest.fn(),
  };
  const prisma = db as unknown as PrismaService;
  const service = new PollsService(prisma, new AuthzService(prisma));
  const vote = () => service.vote('resident', 'society', 'flat', 'poll', { choices: [1] });

  beforeEach(() => {
    jest.resetAllMocks();
    db.flat.findUnique.mockResolvedValue({ buildingId: 'building', building: { societyId: 'society' } });
    db.societyMembership.findUnique.mockResolvedValue({ role: 'RESIDENT', status: 'ACTIVE' });
    db.residentFlatMembership.findFirst.mockResolvedValue({ relationship: 'OWNER' });
    db.poll.findFirst.mockResolvedValue(poll);
    db.pollVote.findFirst.mockResolvedValue(null);
    db.pollVote.create.mockResolvedValue({ id: 'vote-1', choices: [1] });
    db.pollVote.update.mockResolvedValue({ id: 'vote-1', choices: [0] });
    db.$transaction.mockImplementation((run: (tx: typeof db) => Promise<unknown>) => run(db));
  });

  it('rejects an unassigned flat', async () => {
    db.residentFlatMembership.findFirst.mockResolvedValue(null);
    await expect(vote()).rejects.toMatchObject({ status: 403 });
    expect(db.pollVote.create).not.toHaveBeenCalled();
  });

  it('rejects a flat even if the user belongs to it in another society', async () => {
    db.flat.findUnique.mockResolvedValue({ building: { societyId: 'another' } });
    await expect(vote()).rejects.toMatchObject({ status: 403 });
    expect(db.poll.findFirst).not.toHaveBeenCalled();
  });

  it('scopes poll lookup to the route society', async () => {
    db.poll.findFirst.mockResolvedValue(null);
    await expect(vote()).rejects.toMatchObject({ status: 404 });
    expect(db.poll.findFirst).toHaveBeenCalledWith({ where: { id: 'poll', societyId: 'society' } });
  });

  it('does not expose an owners-only poll to a tenant', async () => {
    db.residentFlatMembership.findFirst.mockResolvedValueOnce({ relationship: 'TENANT' }).mockResolvedValueOnce(null);
    db.poll.findFirst.mockResolvedValue({ ...poll, audience: 'OWNERS' });
    await expect(vote()).rejects.toMatchObject({ status: 404 });
    expect(db.pollVote.create).not.toHaveBeenCalled();
  });

  it('does not allow a vote from a different building', async () => {
    db.poll.findFirst.mockResolvedValue({ ...poll, audience: 'BUILDING', buildingId: 'another-building' });
    await expect(vote()).rejects.toMatchObject({ status: 404 });
    expect(db.pollVote.create).not.toHaveBeenCalled();
  });

  it.each([{ closedAt: new Date() }, { closesAt: new Date(1) }])('blocks votes after close %j', async (end) => {
    db.poll.findFirst.mockResolvedValue({ ...poll, ...end });
    await expect(vote()).rejects.toMatchObject({ status: 409 });
    expect(db.pollVote.create).not.toHaveBeenCalled();
  });

  it('casts one ballot per flat', async () => {
    await vote();
    expect(db.pollVote.findFirst).toHaveBeenCalledWith({ where: { pollId: 'poll', flatId: 'flat' }, select: { id: true } });
    expect(db.pollVote.create).toHaveBeenCalledWith({
      data: { pollId: 'poll', flatId: 'flat', userId: 'resident', choices: [1] },
    });
  });

  it('lets a housemate change the flat ballot instead of adding a second one', async () => {
    db.pollVote.findFirst.mockResolvedValueOnce({ id: 'vote-1' });
    await service.vote('housemate', 'society', 'flat', 'poll', { choices: [0] });
    expect(db.pollVote.create).not.toHaveBeenCalled();
    expect(db.pollVote.update).toHaveBeenCalledWith({
      where: { id: 'vote-1' },
      data: { choices: [0], userId: 'housemate' },
    });
  });

  it('shows a resident the ballot cast for their flat, whoever cast it', async () => {
    db.poll.findMany.mockResolvedValue([poll]);
    db.$queryRaw.mockResolvedValue([]);
    db.pollVote.findMany.mockResolvedValue([{ pollId: 'poll', choices: [1] }]);

    const page = await service.listResident('housemate', 'society', 'flat', {});

    expect(db.pollVote.findMany).toHaveBeenCalledWith({
      where: { flatId: 'flat', pollId: { in: ['poll'] } },
      select: { pollId: true, choices: true },
    });
    expect(page.items[0].myChoices).toEqual([1]);
  });
});

describe('Poll and expense validation', () => {
  it.each([0, -1, 10.25, '1200', 2_147_483_648])('rejects invalid paise amount %p', async (amountMinor) => {
    const dto = plainToInstance(CreateExpenseDto, {
      amountMinor, category: 'Utilities', vendor: 'Water Board', expenseDate: '2026-11-20',
    });
    expect((await validate(dto)).map((error) => error.property)).toEqual(['amountMinor']);
  });

  it('requires distinct non-blank poll options', async () => {
    const dto = plainToInstance(CreatePollDto, {
      question: 'Which day?', options: [' ', ' '], mode: 'SINGLE', audience: 'SOCIETY',
      opensAt: '2026-11-20T00:00:00Z', closesAt: '2026-11-21T00:00:00Z',
    });
    expect((await validate(dto)).map((error) => error.property)).toContain('options');
  });
});
