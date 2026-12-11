import { Injectable } from '@nestjs/common';
import { Poll, Prisma } from '@prisma/client';
import type { CursorPage, PollView } from '../../../../packages/shared-types/src/polls-expenses';
import { AppException } from '../common/app.exception';
import { AuthzService } from '../common/authz.service';
import { PrismaService } from '../common/prisma.service';
import { CommunityCreateKey, createOnce } from './community-writes';
import { CreatePollDto, ListCommunityQueryDto, PutPollVoteDto } from './polls-expenses.dto';

function pollStatus(poll: Poll, now: Date): PollView['status'] {
  if (poll.closedAt || poll.closesAt <= now) return 'CLOSED';
  return poll.opensAt > now ? 'SCHEDULED' : 'OPEN';
}

@Injectable()
export class PollsService {
  constructor(private readonly prisma: PrismaService, private readonly authz: AuthzService) {}

  async create(userId: string, societyId: string, dto: CreatePollDto, key?: CommunityCreateKey) {
    await this.authz.society(userId, societyId, ['SOCIETY_ADMIN']);
    const opensAt = new Date(dto.opensAt);
    const closesAt = new Date(dto.closesAt);
    if (!(closesAt > opensAt)) {
      throw AppException.badRequest('INVALID_POLL_WINDOW', 'Closing time must be after opening time');
    }
    if ((dto.audience === 'BUILDING') !== Boolean(dto.buildingId)) {
      throw AppException.badRequest('INVALID_POLL_AUDIENCE', 'Select a building only for a building poll');
    }

    return createOnce(this.prisma, key, async (tx) => {
      if (dto.buildingId) {
        const building = await tx.building.findFirst({ where: { id: dto.buildingId, societyId } });
        if (!building) throw AppException.notFound('BUILDING_NOT_FOUND', 'Building not found in this society');
      }
      const poll = await tx.poll.create({
        data: { ...dto, societyId, opensAt, closesAt, liveResults: dto.liveResults ?? false },
      });
      await this.audit(tx, userId, societyId, poll.id, 'POLL_CREATE');
      return { id: poll.id };
    });
  }

  async listAdmin(userId: string, societyId: string, query: ListCommunityQueryDto) {
    await this.authz.society(userId, societyId, ['SOCIETY_ADMIN']);
    return this.list({ societyId }, query);
  }

  async listResident(userId: string, societyId: string, flatId: string, query: ListCommunityQueryDto) {
    const audiences = await this.residentAudiences(userId, societyId, flatId);
    return this.list({ societyId, OR: audiences }, query, flatId);
  }

  /** `flatId` is set for a resident's view: results stay hidden until close, and myChoices is the flat's ballot. */
  private async list(where: Prisma.PollWhereInput, query: ListCommunityQueryDto, flatId?: string): Promise<CursorPage<PollView>> {
    const limit = query.limit ?? 50;
    const cursor = query.cursor && await this.prisma.poll.findFirst({
      where: { ...where, id: query.cursor },
      select: { id: true, createdAt: true },
    });
    if (query.cursor && !cursor) return { items: [], nextCursor: null };

    const polls = await this.prisma.poll.findMany({
      where: cursor ? {
        AND: [where, { OR: [
          { createdAt: { lt: cursor.createdAt } },
          { createdAt: cursor.createdAt, id: { lt: cursor.id } },
        ] }],
      } : where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const rows = polls.slice(0, limit);
    const now = new Date();
    const visible = rows.filter((poll) => {
      const status = pollStatus(poll, now);
      return !flatId || status === 'CLOSED' || (status === 'OPEN' && poll.liveResults);
    });
    const [counts, votes] = await Promise.all([
      visible.length ? this.prisma.$queryRaw<{ pollId: string; choice: number; count: number }[]>`
        SELECT poll_id AS "pollId", choice, COUNT(*)::integer AS count
        FROM poll_votes CROSS JOIN LATERAL unnest(choices) AS choice
        WHERE poll_id IN (${Prisma.join(visible.map((poll) => Prisma.sql`${poll.id}::uuid`))})
        GROUP BY poll_id, choice
      ` : [],
      flatId && rows.length ? this.prisma.pollVote.findMany({
        where: { flatId, pollId: { in: rows.map((poll) => poll.id) } },
        select: { pollId: true, choices: true },
      }) : [],
    ]);
    const results = new Map(visible.map((poll) => [poll.id, poll.options.map(() => 0)]));
    for (const { pollId, choice, count } of counts) {
      const result = results.get(pollId);
      if (result) result[choice] = count;
    }
    const ballots = new Map<string, number[]>(votes.map((vote) => [vote.pollId, vote.choices] as const));

    return {
      items: rows.map((poll) => ({
        id: poll.id,
        question: poll.question,
        options: poll.options,
        mode: poll.mode,
        audience: poll.audience,
        buildingId: poll.buildingId,
        liveResults: poll.liveResults,
        opensAt: poll.opensAt.toISOString(),
        closesAt: poll.closesAt.toISOString(),
        closedAt: poll.closedAt?.toISOString() ?? null,
        status: pollStatus(poll, now),
        myChoices: ballots.get(poll.id) ?? [],
        results: results.get(poll.id) ?? null,
      })),
      nextCursor: polls.length > limit ? rows[limit - 1].id : null,
    };
  }

  async vote(userId: string, societyId: string, flatId: string, pollId: string, dto: PutPollVoteDto) {
    const audiences = await this.residentAudiences(userId, societyId, flatId);
    return this.withPoll(societyId, pollId, async (tx, poll) => {
      const eligible = audiences.some((rule) => rule.audience === poll.audience
        && (rule.audience !== 'BUILDING' || rule.buildingId === poll.buildingId));
      if (!eligible) throw AppException.notFound('POLL_NOT_FOUND', 'Poll not found');
      if (pollStatus(poll, new Date()) !== 'OPEN') {
        throw AppException.conflict('POLL_NOT_OPEN', 'This poll is not accepting votes');
      }
      if (dto.choices.some((choice) => choice >= poll.options.length) ||
          (poll.mode === 'SINGLE' && dto.choices.length !== 1)) {
        throw AppException.badRequest('INVALID_POLL_CHOICES', 'Select valid options for this poll');
      }

      const choices = [...dto.choices].sort((a, b) => a - b);
      // One ballot per flat: any member's vote replaces the flat's earlier ballot.
      const existing = await tx.pollVote.findFirst({ where: { pollId, flatId }, select: { id: true } });
      const ballot = existing
        ? await tx.pollVote.update({ where: { id: existing.id }, data: { choices, userId } })
        : await tx.pollVote.create({ data: { pollId, flatId, userId, choices } });
      return { choices: ballot.choices };
    });
  }

  async close(userId: string, societyId: string, pollId: string) {
    await this.authz.society(userId, societyId, ['SOCIETY_ADMIN']);
    return this.withPoll(societyId, pollId, async (tx, poll) => {
      const now = new Date();
      if (pollStatus(poll, now) === 'CLOSED') return { id: poll.id };
      await tx.poll.update({ where: { id: poll.id }, data: { closedAt: now } });
      await this.audit(tx, userId, societyId, poll.id, 'POLL_CLOSE');
      return { id: poll.id };
    });
  }

  async delete(userId: string, societyId: string, pollId: string) {
    await this.authz.society(userId, societyId, ['SOCIETY_ADMIN']);
    await this.withPoll(societyId, pollId, async (tx, poll) => {
      await tx.poll.delete({ where: { id: poll.id } });
      await this.audit(tx, userId, societyId, poll.id, 'POLL_DELETE');
    });
  }

  private async residentAudiences(userId: string, societyId: string, flatId: string) {
    const context = await this.authz.flat(userId, flatId, ['RESIDENT']);
    if (context.societyId !== societyId) {
      throw AppException.forbidden('FLAT_OUTSIDE_SOCIETY', 'Flat is outside this society');
    }
    const owner = await this.prisma.residentFlatMembership.findFirst({
      where: { userId, flatId, endedAt: null, relationship: 'OWNER' },
      select: { flatId: true },
    });
    const audiences = [
      { audience: 'SOCIETY' as const },
      { audience: 'BUILDING' as const, buildingId: context.flat.buildingId },
    ];
    return owner ? [...audiences, { audience: 'OWNERS' as const }] : audiences;
  }

  private withPoll<T>(societyId: string, id: string, run: (tx: Prisma.TransactionClient, poll: Poll) => Promise<T>) {
    return this.prisma.$transaction(async (tx) => {
      // Serialize votes, close and delete. Check the voting window after acquiring the lock.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('poll'), hashtext(${id}))`;
      const poll = await tx.poll.findFirst({ where: { id, societyId } });
      if (!poll) throw AppException.notFound('POLL_NOT_FOUND', 'Poll not found');
      return run(tx, poll);
    });
  }

  private audit(tx: Prisma.TransactionClient, userId: string, societyId: string, id: string, action: string) {
    return tx.auditLog.create({
      data: { societyId, actorUserId: userId, actorRole: 'SOCIETY_ADMIN', entityType: 'Poll', entityId: id, action },
    });
  }
}
