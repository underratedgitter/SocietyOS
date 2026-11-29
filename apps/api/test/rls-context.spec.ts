import { Prisma, PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response } from 'express';
import { PrismaService, rlsSettings } from '../src/common/prisma.service';
import {
  getRlsContext,
  RlsBypass,
  RlsContextMiddleware,
  runWithMemberSocieties,
  runWithRlsBypass,
  runWithSociety,
  setRequestSocietyId,
  setRequestUserId,
} from '../src/common/rls-context';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';

/** Runs fn inside a fresh per-request context, as RlsContextMiddleware does for HTTP. */
function inRequest<T>(fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    new RlsContextMiddleware().use({} as Request, {} as Response, (() => {
      fn().then(resolve, reject);
    }) as NextFunction);
  });
}

describe('RLS request context', () => {
  it('has no context outside a request, so queries are denied by default', () => {
    expect(getRlsContext()).toBeUndefined();
    expect(rlsSettings(getRlsContext())).toBeNull();
  });

  it('gives each request its own empty context', async () => {
    await inRequest(async () => {
      setRequestSocietyId(A);
      expect(getRlsContext()).toEqual({ societyId: A });
    });
    await inRequest(async () => expect(getRlsContext()).toEqual({}));
  });

  it('binds a request to one society and refuses to switch it', async () => {
    await inRequest(async () => {
      setRequestUserId(USER);
      setRequestSocietyId(A);
      setRequestSocietyId(A.toUpperCase());
      expect(() => setRequestSocietyId(B)).toThrow(expect.objectContaining({ code: 'CROSS_TENANT_CONTEXT' }));
      expect(getRlsContext()).toEqual({ societyId: A, userId: USER });
    });
  });

  it('ignores ids that are not UUIDs, leaving the request without a tenant', async () => {
    await inRequest(async () => {
      setRequestSocietyId('not-a-uuid');
      setRequestUserId("x' OR '1'='1");
      expect(rlsSettings(getRlsContext())).toBeNull();
    });
  });

  it('runWithSociety scopes work to one society and rejects a different one inside a scoped request', async () => {
    await inRequest(async () => {
      setRequestUserId(USER);
      await runWithSociety(A, async () => {
        expect(rlsSettings(getRlsContext())).toEqual({ societyId: A, userId: USER, bypass: 'off' });
      });
      setRequestSocietyId(A);
      await expect(runWithSociety(A, async () => 'same')).resolves.toBe('same');
      await expect(runWithSociety(B, async () => 'other')).rejects.toMatchObject({ code: 'CROSS_TENANT_CONTEXT' });
    });
  });

  it('runWithSociety never inherits a bypass', async () => {
    await runWithRlsBypass('MAINTENANCE_SWEEP', () =>
      runWithSociety(A, async () => {
        expect(rlsSettings(getRlsContext())).toEqual({ societyId: A, userId: '', bypass: 'off' });
      }),
    );
  });

  it('runWithRlsBypass carries a reason and no society, and ends with its scope', async () => {
    await inRequest(async () => {
      setRequestUserId(USER);
      setRequestSocietyId(A);
      await runWithRlsBypass('TENANT_RESOLVE', async () => {
        expect(getRlsContext()).toEqual({ userId: USER, bypassReason: 'TENANT_RESOLVE' });
        expect(rlsSettings(getRlsContext())).toEqual({ societyId: '', userId: USER, bypass: 'on' });
      });
      expect(getRlsContext()).toEqual({ societyId: A, userId: USER });
    });
  });

  it('rejects a bypass without an inventory-style reason', async () => {
    await expect(runWithRlsBypass('', async () => 1)).rejects.toThrow('Invalid RLS bypass reason');
    await expect(runWithRlsBypass('tenant resolve', async () => 1)).rejects.toThrow('Invalid RLS bypass reason');
  });

  it('runWithMemberSocieties scopes reads to the valid member societies only', async () => {
    await runWithMemberSocieties([A, 'bogus', B], async () => {
      expect(rlsSettings(getRlsContext())).toEqual({ societyId: `${A},${B}`, userId: '', bypass: 'off' });
    });
    await runWithMemberSocieties([], async () => expect(rlsSettings(getRlsContext())).toBeNull());
    await runWithSociety(A, () =>
      expect(runWithMemberSocieties([A, B], async () => 1)).rejects.toMatchObject({ code: 'CROSS_TENANT_CONTEXT' }),
    );
  });

  it('@RlsBypass runs the whole method in a bypass scope', async () => {
    class Service {
      @RlsBypass('AUTH_SIGN_IN')
      async signIn(value: number): Promise<{ value: number; reason?: string }> {
        return { value, reason: getRlsContext()?.bypassReason };
      }
    }
    await expect(new Service().signIn(7)).resolves.toEqual({ value: 7, reason: 'AUTH_SIGN_IN' });
    expect(getRlsContext()).toBeUndefined();
  });
});

describe('PrismaService RLS wrapper', () => {
  let prisma: PrismaService;
  let transaction: jest.SpyInstance;
  let executeRaw: jest.SpyInstance;
  const setConfigMarker = { setConfig: true };

  beforeEach(() => {
    prisma = new PrismaService();
    executeRaw = jest
      .spyOn(PrismaClient.prototype, '$executeRaw')
      .mockReturnValue(setConfigMarker as unknown as Prisma.PrismaPromise<number>);
    transaction = jest.spyOn(PrismaClient.prototype, '$transaction');
  });

  afterEach(() => jest.restoreAllMocks());

  const setConfigValues = () => executeRaw.mock.calls.map((call: unknown[]) => call.slice(1));

  it('runs a standalone query in one transaction after set_config, once however often it is awaited', async () => {
    transaction.mockResolvedValue([1, ['row']]);
    await runWithSociety(A, async () => {
      setRequestUserId(USER);
      const query = prisma.society.findMany();
      await expect(query).resolves.toEqual(['row']);
      await expect(query).resolves.toEqual(['row']);
      await query.then(() => undefined);
    });
    expect(transaction).toHaveBeenCalledTimes(1);
    const [batch] = transaction.mock.calls[0] as [unknown[]];
    expect(batch).toHaveLength(2);
    expect(batch[0]).toBe(setConfigMarker);
    expect(batch[1]).toEqual(expect.objectContaining({ [Symbol.toStringTag]: 'PrismaPromise' }));
    expect(setConfigValues()).toEqual([[A, USER, 'off']]);
  });

  it('scopes raw queries the same way', async () => {
    transaction.mockResolvedValue([1, [{ ok: 1 }]]);
    await runWithRlsBypass('TENANT_RESOLVE', async () => {
      await expect(prisma.$queryRaw`SELECT 1 AS ok`).resolves.toEqual([{ ok: 1 }]);
    });
    expect(setConfigValues()).toEqual([['', '', 'on']]);
  });

  it('prepends set_config to a batch transaction and hides its result', async () => {
    transaction.mockResolvedValue([1, 'first', 'second']);
    const result = await runWithSociety(A, () =>
      prisma.$transaction([prisma.society.count(), prisma.building.count()]),
    );
    expect(result).toEqual(['first', 'second']);
    const [batch] = transaction.mock.calls[0] as [unknown[]];
    expect(batch).toHaveLength(3);
    expect(batch[0]).toBe(setConfigMarker);
  });

  it('runs set_config first inside an interactive transaction and keeps its options', async () => {
    const statements: string[] = [];
    const tx = {
      $executeRaw: jest.fn((_strings: TemplateStringsArray, ...values: unknown[]) => {
        statements.push(`set_config ${values.join('|')}`);
        return Promise.resolve(1);
      }),
    };
    transaction.mockImplementation((callback: (client: typeof tx) => Promise<unknown>) => callback(tx));
    const options = { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 1000 };
    const result = await runWithSociety(B, () =>
      prisma.$transaction(async () => {
        statements.push('advisory lock and body');
        return 'done';
      }, options),
    );
    expect(result).toBe('done');
    expect(statements).toEqual([`set_config ${B}||off`, 'advisory lock and body']);
    expect(transaction.mock.calls[0][1]).toBe(options);
  });

  it('adds nothing without context, so the database denies the query', async () => {
    const tx = { $executeRaw: jest.fn() };
    transaction.mockImplementation((callback: (client: typeof tx) => Promise<unknown>) => callback(tx));
    await prisma.$transaction(async () => 'unscoped');
    expect(tx.$executeRaw).not.toHaveBeenCalled();

    transaction.mockResolvedValue(['a']);
    const batch = [prisma.society.count()];
    await prisma.$transaction(batch);
    expect(transaction.mock.calls[1][0]).toHaveLength(1);
  });
});
