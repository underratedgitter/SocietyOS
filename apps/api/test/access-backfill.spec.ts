import { AccessBackfillController, BackfillAccessEventDto } from '../src/access/access-backfill.controller';
import { AuthedRequest } from '../src/auth/jwt-auth.guard';

interface StoredEvent {
  requestId: string;
  accessPointId: string;
  requestedAt: Date;
  backfilledAt: Date;
  backfilledByUserId: string;
  meta: { logReference: string };
}

const ACCESS_POINT_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';

function setup() {
  const events: StoredEvent[] = [];
  const audits: { meta: { occurredAt: string } }[] = [];
  const tx = {
    accessPoint: { findFirst: async () => ({ id: ACCESS_POINT_ID }) },
    accessEvent: {
      create: async ({ data }: { data: StoredEvent }) => {
        events.push(data);
        return data;
      },
    },
    auditLog: { create: async ({ data }: { data: { meta: { occurredAt: string } } }) => audits.push(data) },
  };
  const prisma = {
    accessEvent: { findFirst: async () => events[0] ?? null },
    $transaction: async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
  };
  const controller = new AccessBackfillController(prisma as never);
  const req = { user: { sub: USER_ID }, membership: { societyId: 'society', role: 'GUARD' } } as unknown as AuthedRequest;
  const entry = (offsetMs: number): BackfillAccessEventDto => ({
    accessPointId: ACCESS_POINT_ID,
    requestId: '33333333-3333-4333-8333-333333333333',
    occurredAt: new Date(Date.now() + offsetMs).toISOString(),
    logReference: 'Paper log 14, line 7',
  });
  return { controller, req, events, audits, entry };
}

describe('AccessBackfillController clock skew', () => {
  it('clamps an entry time up to two minutes ahead to the server time', async () => {
    const { controller, req, events, audits, entry } = setup();
    const dto = entry(90_000);
    await controller.backfill(req, dto);
    expect(events).toHaveLength(1);
    expect(events[0].requestedAt.getTime()).toBe(events[0].backfilledAt.getTime());
    expect(audits[0].meta.occurredAt).toBe(events[0].requestedAt.toISOString());
  });

  it('treats a retry of a clamped entry as a replay, not a conflicting request', async () => {
    const { controller, req, events, entry } = setup();
    const dto = entry(90_000);
    await controller.backfill(req, dto);
    await expect(controller.backfill(req, dto)).resolves.toBe(events[0]);
    expect(events).toHaveLength(1);
  });

  it('rejects an entry time more than two minutes ahead', async () => {
    const { controller, req, events, entry } = setup();
    await expect(controller.backfill(req, entry(150_000))).rejects.toMatchObject({ code: 'BACKFILL_TIME_OUT_OF_RANGE' });
    expect(events).toHaveLength(0);
  });

  it('keeps a past entry time unchanged', async () => {
    const { controller, req, events, entry } = setup();
    const dto = entry(-60_000);
    await controller.backfill(req, dto);
    expect(events[0].requestedAt.toISOString()).toBe(dto.occurredAt);
  });
});
