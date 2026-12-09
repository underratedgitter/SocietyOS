import { CredentialType, Prisma } from '@prisma/client';
import { AccessEngineService, VerifyContext } from '../src/access/access-engine.service';
import { CredentialsService } from '../src/visitors/credentials.service';
import { PrismaService } from '../src/common/prisma.service';
import { RateLimitService } from '../src/common/rate-limit.service';
import { MqttService } from '../src/devices/mqtt.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { BiometricsService } from '../src/devices/biometrics.service';

describe('AccessEngineService replay protection', () => {
  const SOCIETY = '11111111-1111-4111-8111-111111111111';
  const AP = '33333333-3333-4333-8333-333333333333';
  const DEVICE = '55555555-5555-4555-8555-555555555555';
  const credentials = new CredentialsService();
  const QR = 'qr-token-abcdefghijklmnopqrstuvwx';

  const deviceCtx = (requestId: string, overrides: Partial<VerifyContext> = {}): VerifyContext => ({
    societyId: SOCIETY,
    accessPointId: AP,
    credentialType: 'QR',
    credential: QR,
    requestId,
    source: 'DEVICE',
    deviceId: DEVICE,
    deviceUid: 'gate-01',
    ...overrides,
  });

  function buildPrisma() {
    const pass = {
      id: 'pass-1',
      societyId: SOCIETY,
      hostUserId: 'host-1',
      status: 'ACTIVE',
      validFrom: new Date(Date.now() - 3_600_000),
      validUntil: new Date(Date.now() + 3_600_000),
      usedCount: 0,
      maxUses: 5,
      visitor: { name: 'Guest' },
      accessPoints: [{ accessPointId: AP }],
      flat: { flatNumber: '101' },
    };
    const prisma = {
      idempotencyRecord: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      securityAlert: { create: jest.fn().mockResolvedValue({}) },
      accessPoint: { findFirst: jest.fn().mockResolvedValue({ id: AP, name: 'Main Gate' }) },
      device: { findUnique: jest.fn().mockResolvedValue({ id: DEVICE, societyId: SOCIETY, status: 'ACTIVE' }) },
      deviceAccessPoint: { findUnique: jest.fn().mockResolvedValue({ id: 'link-1' }) },
      deviceCredential: { findFirst: jest.fn().mockResolvedValue({ id: 'cred-dev-1' }) },
      visitorPassCredential: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'cred-1',
          type: CredentialType.QR,
          credentialHash: credentials.hash(QR),
          pass,
        }),
      },
      visitorPass: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue(pass),
      },
      visitorPassUse: {
        create: jest.fn().mockResolvedValue({ id: 'use-1' }),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      gateCommand: {
        create: jest.fn().mockResolvedValue({ id: 'cmd-1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      accessEvent: { create: jest.fn().mockResolvedValue({ id: 'evt-1' }) },
      inTransaction: false,
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation(async (cb: (tx: typeof prisma) => Promise<unknown>) => {
      prisma.inTransaction = true;
      try {
        return await cb(prisma);
      } finally {
        prisma.inTransaction = false;
      }
    });
    return prisma;
  }

  function buildEngine(prisma: ReturnType<typeof buildPrisma>) {
    const rateLimit = {
      hit: jest.fn().mockResolvedValue({ allowed: true, count: 1 }),
      decrement: jest.fn().mockResolvedValue(undefined),
    };
    const mqtt = { publishCommand: jest.fn().mockResolvedValue(undefined) };
    const notifications = { notifyGateArrival: jest.fn().mockResolvedValue(undefined) };
    const biometrics = {
      verifyResidentBiometric: jest.fn().mockResolvedValue({
        decision: 'AUTHORIZED' as const,
        reasonCode: 'VALID_RESIDENT_BIOMETRIC',
        accessEventId: 'evt-bio-1',
      }),
    };
    const engine = new AccessEngineService(
      prisma as unknown as PrismaService,
      credentials,
      rateLimit as unknown as RateLimitService,
      mqtt as unknown as MqttService,
      notifications as unknown as NotificationsService,
      biometrics as unknown as BiometricsService,
    );
    return { engine, rateLimit, mqtt, notifications, biometrics };
  }

  it('writes the replay record inside the redemption transaction', async () => {
    const prisma = buildPrisma();
    const seenInTx: boolean[] = [];
    prisma.idempotencyRecord.create.mockImplementation(async () => {
      seenInTx.push(prisma.inTransaction);
      return {};
    });
    const { engine, mqtt } = buildEngine(prisma);

    const res = await engine.verify(deviceCtx('req-1'));

    expect(res.decision).toBe('AUTHORIZED');
    expect(seenInTx).toEqual([true]);
    expect(prisma.idempotencyRecord.create.mock.calls[0][0].data).toMatchObject({
      key: `access-verify:${DEVICE}:req-1`,
      requestHash: credentials.hash(QR),
      responseBody: { decision: 'AUTHORIZED', commandId: res.commandId },
    });
    expect(mqtt.publishCommand).toHaveBeenCalledTimes(1);
  });

  it('a concurrent duplicate requestId replays the winner instead of redeeming and opening again', async () => {
    const prisma = buildPrisma();
    const winner = {
      requestHash: credentials.hash(QR),
      responseBody: { decision: 'AUTHORIZED', reasonCode: 'VALID_VISITOR_PASS', accessEventId: 'evt-winner', commandId: 'cmd-winner' },
      expiresAt: new Date(Date.now() + 60_000),
    };
    // Not yet visible at the pre-check (winner still in flight), visible after the unique-key clash.
    prisma.idempotencyRecord.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(winner);
    prisma.idempotencyRecord.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`key`)', {
        code: 'P2002',
        clientVersion: '6.16.0',
        meta: { target: ['key'] },
      }),
    );
    const { engine, mqtt, notifications } = buildEngine(prisma);

    const res = await engine.verify(deviceCtx('req-dup'));

    expect(res).toEqual(winner.responseBody);
    expect(mqtt.publishCommand).not.toHaveBeenCalled();
    expect(notifications.notifyGateArrival).not.toHaveBeenCalled();
  });

  it('rejects a concurrent duplicate that carries a different credential', async () => {
    const prisma = buildPrisma();
    prisma.idempotencyRecord.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
      requestHash: credentials.hash('another-credential-value'),
      responseBody: { decision: 'DENIED', reasonCode: 'INVALID_CREDENTIAL', accessEventId: 'evt-x' },
      expiresAt: new Date(Date.now() + 60_000),
    });
    prisma.idempotencyRecord.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: '6.16.0' }),
    );
    const { engine, mqtt } = buildEngine(prisma);

    await expect(engine.verify(deviceCtx('req-dup-2'))).rejects.toMatchObject({
      code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
      status: 409,
    });
    expect(mqtt.publishCommand).not.toHaveBeenCalled();
  });

  it('rewrites the replay record to the denial when the gate command cannot be dispatched', async () => {
    const prisma = buildPrisma();
    prisma.accessEvent.create.mockResolvedValueOnce({ id: 'evt-auth' }).mockResolvedValueOnce({ id: 'evt-denied' });
    const { engine, mqtt } = buildEngine(prisma);
    mqtt.publishCommand.mockRejectedValueOnce(new Error('MQTT_BROKER_UNAVAILABLE'));

    const res = await engine.verify(deviceCtx('req-mqtt-down'));

    expect(res).toEqual({ decision: 'DENIED', reasonCode: 'CONTROLLER_UNAVAILABLE', accessEventId: 'evt-denied' });
    expect(prisma.idempotencyRecord.update).toHaveBeenCalledWith({
      where: { key: `access-verify:${DEVICE}:req-mqtt-down` },
      data: { responseBody: res },
    });
  });

  it('replays a cached biometric decision instead of actuating the gate again', async () => {
    const prisma = buildPrisma();
    const cachedResponse = { decision: 'AUTHORIZED', reasonCode: 'VALID_RESIDENT_BIOMETRIC', accessEventId: 'evt-bio-0' };
    prisma.idempotencyRecord.findUnique.mockResolvedValueOnce({
      requestHash: credentials.hash('face-template-hash-0001'),
      responseBody: cachedResponse,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const { engine, biometrics } = buildEngine(prisma);

    const res = await engine.verify(
      deviceCtx('req-bio-retry', { credentialType: 'FACE', credential: 'face-template-hash-0001' }),
    );

    expect(res).toEqual(cachedResponse);
    expect(biometrics.verifyResidentBiometric).not.toHaveBeenCalled();
  });

  it('rate-limits, records and targets the requesting reader for a fresh biometric scan', async () => {
    const prisma = buildPrisma();
    const { engine, biometrics, rateLimit } = buildEngine(prisma);

    const res = await engine.verify(
      deviceCtx('req-bio-1', { credentialType: 'FINGERPRINT', credential: 'finger-template-hash-01' }),
    );

    expect(res).toEqual({ decision: 'AUTHORIZED', reasonCode: 'VALID_RESIDENT_BIOMETRIC', accessEventId: 'evt-bio-1' });
    expect(rateLimit.hit).toHaveBeenCalledWith(`verify:device:${DEVICE}`, 60, 60);
    expect(biometrics.verifyResidentBiometric).toHaveBeenCalledWith(
      SOCIETY,
      { accessPointId: AP, templateHash: 'finger-template-hash-01', type: 'FINGERPRINT' },
      { deviceId: DEVICE, requestId: 'req-bio-1' },
    );
    expect(prisma.idempotencyRecord.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ key: `access-verify:${DEVICE}:req-bio-1`, responseBody: { pending: true } }),
    });
  });

  it('dispatches exactly once for simultaneous identical biometric requests', async () => {
    const prisma = buildPrisma();
    let claimed = false;
    prisma.idempotencyRecord.create.mockImplementation(async () => {
      if (claimed) throw new Prisma.PrismaClientKnownRequestError('Unique key', { code: 'P2002', clientVersion: '6.16.0' });
      claimed = true;
      return {};
    });
    prisma.idempotencyRecord.findUnique.mockImplementation(async () => claimed ? {
      requestHash: credentials.hash('same-face'), responseBody: { pending: true },
      expiresAt: new Date(Date.now() + 60_000),
    } : null);
    const { engine, biometrics } = buildEngine(prisma);
    const ctx = deviceCtx('parallel-bio', { credentialType: 'FACE', credential: 'same-face' });
    const results = await Promise.allSettled([engine.verify(ctx), engine.verify(ctx)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(biometrics.verifyResidentBiometric).toHaveBeenCalledTimes(1);
  });

  it('claims a biometric request before concurrent callers can actuate', async () => {
    const prisma = buildPrisma();
    prisma.idempotencyRecord.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique key', { code: 'P2002', clientVersion: '6.16.0' }),
    );
    prisma.idempotencyRecord.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
      requestHash: credentials.hash('face-template'), responseBody: { pending: true },
      expiresAt: new Date(Date.now() + 60_000),
    });
    const { engine, biometrics } = buildEngine(prisma);
    await expect(engine.verify(deviceCtx('bio-race', { credentialType: 'FACE', credential: 'face-template' })))
      .rejects.toMatchObject({ code: 'REQUEST_IN_PROGRESS' });
    expect(biometrics.verifyResidentBiometric).not.toHaveBeenCalled();
  });

  it('does not reach the biometric reader once the device flood limit is exceeded', async () => {
    const prisma = buildPrisma();
    const { engine, biometrics, rateLimit } = buildEngine(prisma);
    rateLimit.hit.mockResolvedValueOnce({ allowed: false, count: 61 });

    const res = await engine.verify(
      deviceCtx('req-bio-flood', { credentialType: 'FACE', credential: 'face-template-hash-0002' }),
    );

    expect(res.decision).toBe('DENIED');
    expect(res.reasonCode).toBe('RATE_LIMIT_EXCEEDED');
    expect(biometrics.verifyResidentBiometric).not.toHaveBeenCalled();
  });

  it('clears an expired replay record so a reused requestId is evaluated afresh', async () => {
    const prisma = buildPrisma();
    prisma.idempotencyRecord.findUnique.mockResolvedValueOnce({
      requestHash: credentials.hash(QR),
      responseBody: { decision: 'DENIED', reasonCode: 'PASS_NOT_YET_VALID', accessEventId: 'evt-old' },
      expiresAt: new Date(Date.now() - 1_000),
    });
    const { engine } = buildEngine(prisma);

    const res = await engine.verify(deviceCtx('req-old'));

    expect(prisma.idempotencyRecord.deleteMany).toHaveBeenCalledWith({
      where: { key: `access-verify:${DEVICE}:req-old`, expiresAt: { lte: expect.any(Date) } },
    });
    expect(res.decision).toBe('AUTHORIZED');
  });

  describe('PIN guessing', () => {
    const PIN = '123456';
    const guessKey = `verify:pin-guess:${DEVICE}`;
    const pinCtx = (requestId: string, credential = PIN) =>
      deviceCtx(requestId, { credentialType: 'PIN', credential });

    it('stops guesses once the actor exceeds the limit, even when every guessed value is new', async () => {
      const prisma = buildPrisma();
      const { engine, rateLimit } = buildEngine(prisma);
      rateLimit.hit.mockImplementation(async (key: string) =>
        key === guessKey ? { allowed: false, count: 21 } : { allowed: true, count: 1 });

      const res = await engine.verify(pinCtx('req-guess', '000001'));

      expect(res).toMatchObject({ decision: 'DENIED', reasonCode: 'RATE_LIMIT_EXCEEDED' });
      expect(prisma.visitorPassCredential.findFirst).not.toHaveBeenCalled();
      expect(prisma.securityAlert.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ societyId: SOCIETY, type: 'CREDENTIAL_BRUTE_FORCE' }),
      });
    });

    it('keeps an invalid PIN counted against the actor', async () => {
      const prisma = buildPrisma();
      prisma.visitorPassCredential.findFirst.mockResolvedValue(null);
      const { engine, rateLimit } = buildEngine(prisma);

      const res = await engine.verify(pinCtx('req-wrong'));

      expect(res.reasonCode).toBe('INVALID_CREDENTIAL');
      expect(rateLimit.hit).toHaveBeenCalledWith(guessKey, expect.any(Number), expect.any(Number));
      expect(rateLimit.decrement).not.toHaveBeenCalled();
    });

    it('does not count a PIN that belongs to a pass', async () => {
      const prisma = buildPrisma();
      const base = await prisma.visitorPassCredential.findFirst();
      prisma.visitorPassCredential.findFirst.mockResolvedValue({ ...base, type: CredentialType.PIN });
      const { engine, rateLimit } = buildEngine(prisma);

      const res = await engine.verify(pinCtx('req-right'));

      expect(res.decision).toBe('AUTHORIZED');
      expect(rateLimit.decrement).toHaveBeenCalledWith(guessKey);
    });

    it('does not apply the guess limit to high-entropy QR tokens', async () => {
      const { engine, rateLimit } = buildEngine(buildPrisma());

      await engine.verify(deviceCtx('req-qr'));

      expect(rateLimit.hit).not.toHaveBeenCalledWith(guessKey, expect.anything(), expect.anything());
    });
  });

  describe('denial decisions', () => {
    const passOf = async (prisma: ReturnType<typeof buildPrisma>) => (await prisma.visitorPassCredential.findFirst()).pass;
    const expectNothingConsumedOrOpened = (
      prisma: ReturnType<typeof buildPrisma>,
      mqtt: { publishCommand: jest.Mock },
    ) => {
      expect(prisma.visitorPass.updateMany).not.toHaveBeenCalled();
      expect(prisma.visitorPassUse.create).not.toHaveBeenCalled();
      expect(prisma.gateCommand.create).not.toHaveBeenCalled();
      expect(mqtt.publishCommand).not.toHaveBeenCalled();
    };

    it.each([
      ['has expired', { validUntil: new Date(Date.now() - 1000) }, 'PASS_EXPIRED'],
      ['is not valid yet', { validFrom: new Date(Date.now() + 60_000) }, 'PASS_NOT_YET_VALID'],
      ['was revoked', { status: 'REVOKED' }, 'PASS_REVOKED'],
      ['awaits approval', { status: 'PENDING_APPROVAL' }, 'APPROVAL_REQUIRED'],
      ['has no entries left', { usedCount: 5 }, 'PASS_ALREADY_USED'],
      ['belongs to another society', { societyId: 'other-society' }, 'WRONG_SOCIETY'],
      ['is not valid at this access point', { accessPoints: [{ accessPointId: 'other-ap' }] }, 'WRONG_ACCESS_POINT'],
    ])('denies a pass that %s without using it or opening the gate', async (_label, change, reasonCode) => {
      const prisma = buildPrisma();
      Object.assign(await passOf(prisma), change);
      const { engine, mqtt } = buildEngine(prisma);

      const res = await engine.verify(deviceCtx('req-deny'));

      expect(res).toMatchObject({ decision: 'DENIED', reasonCode });
      expect(res.commandId).toBeUndefined();
      expectNothingConsumedOrOpened(prisma, mqtt);
    });

    it('denies a credential that matches no pass', async () => {
      const prisma = buildPrisma();
      prisma.visitorPassCredential.findFirst.mockResolvedValue(null);
      const { engine, mqtt } = buildEngine(prisma);

      await expect(engine.verify(deviceCtx('req-unknown'))).resolves.toMatchObject({
        decision: 'DENIED',
        reasonCode: 'INVALID_CREDENTIAL',
      });
      expectNothingConsumedOrOpened(prisma, mqtt);
    });

    it.each([
      ['an access point outside the society', (p: ReturnType<typeof buildPrisma>) => p.accessPoint.findFirst.mockResolvedValue(null), 'WRONG_ACCESS_POINT'],
      ['a device of another society', (p: ReturnType<typeof buildPrisma>) => p.device.findUnique.mockResolvedValue({ id: DEVICE, societyId: 'other', status: 'ACTIVE' }), 'DEVICE_DISABLED'],
      ['a device that is not active', (p: ReturnType<typeof buildPrisma>) => p.device.findUnique.mockResolvedValue({ id: DEVICE, societyId: SOCIETY, status: 'REVOKED' }), 'DEVICE_DISABLED'],
      ['a device not wired to the access point', (p: ReturnType<typeof buildPrisma>) => p.deviceAccessPoint.findUnique.mockResolvedValue(null), 'WRONG_ACCESS_POINT'],
      ['a device without a command credential', (p: ReturnType<typeof buildPrisma>) => p.deviceCredential.findFirst.mockResolvedValue(null), 'CONTROLLER_UNAVAILABLE'],
    ])('denies a valid pass presented at %s and leaves it unused', async (_label, arrange, reasonCode) => {
      const prisma = buildPrisma();
      arrange(prisma);
      const { engine, mqtt } = buildEngine(prisma);

      const res = await engine.verify(deviceCtx('req-device'));

      expect(res).toMatchObject({ decision: 'DENIED', reasonCode });
      expectNothingConsumedOrOpened(prisma, mqtt);
    });

    it.each([
      ['revoked', { status: 'REVOKED' }, 'PASS_REVOKED'],
      ['expired', { validUntil: new Date(Date.now() - 1000) }, 'PASS_EXPIRED'],
      ['used up by a concurrent scan', { usedCount: 5 }, 'PASS_ALREADY_USED'],
    ])('reports the real reason when the pass was %s between the check and the redemption', async (_label, change, reasonCode) => {
      const prisma = buildPrisma();
      const pass = await passOf(prisma);
      prisma.visitorPass.updateMany.mockResolvedValue({ count: 0 });
      prisma.visitorPass.findUnique.mockResolvedValue({ ...pass, ...change });
      const { engine, mqtt } = buildEngine(prisma);

      const res = await engine.verify(deviceCtx('req-race'));

      expect(res).toMatchObject({ decision: 'DENIED', reasonCode });
      expect(prisma.visitorPassUse.create).not.toHaveBeenCalled();
      expect(prisma.gateCommand.create).not.toHaveBeenCalled();
      expect(mqtt.publishCommand).not.toHaveBeenCalled();
    });

    it('honours a pass up to and including its last millisecond, not after', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
      try {
        const lastMs = new Date('2026-06-01T10:00:00.000Z');
        const prisma = buildPrisma();
        Object.assign(await passOf(prisma), { validFrom: new Date('2026-06-01T09:00:00.000Z'), validUntil: lastMs });
        const { engine } = buildEngine(prisma);

        jest.setSystemTime(lastMs);
        await expect(engine.verify(deviceCtx('req-edge-1'))).resolves.toMatchObject({ decision: 'AUTHORIZED' });
        jest.setSystemTime(new Date(lastMs.getTime() + 1));
        await expect(engine.verify(deviceCtx('req-edge-2'))).resolves.toMatchObject({
          decision: 'DENIED',
          reasonCode: 'PASS_EXPIRED',
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('lets a guard console entry through without issuing a gate command', async () => {
      const prisma = buildPrisma();
      const { engine, mqtt } = buildEngine(prisma);

      const res = await engine.verify(
        deviceCtx('req-guard', { source: 'GUARD_CONSOLE', deviceId: undefined, deviceUid: undefined, actorUserId: 'guard-1' }),
      );

      expect(res).toMatchObject({ decision: 'AUTHORIZED', reasonCode: 'VALID_VISITOR_PASS' });
      expect(res.commandId).toBeUndefined();
      expect(prisma.visitorPassUse.create).toHaveBeenCalledTimes(1);
      expect(prisma.gateCommand.create).not.toHaveBeenCalled();
      expect(mqtt.publishCommand).not.toHaveBeenCalled();
    });
  });
});
